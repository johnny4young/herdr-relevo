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
  GLANCE_ASK_BODY_MAX,
  GLANCE_FILE,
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
import { createGlanceServer, ensureGlanceToken, glanceStatus, stopGlanceDaemon } from "../../mods/relevo/runtime/glance-server.mjs";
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
      const snap = buildGlanceSnapshot({ now, screenAsks: [activeAsk, truncatedAsk, symAsk] });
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
      const freshSnap = buildGlanceSnapshot({ now, screenAsks: [staleAsk] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(freshSnap), { mode: 0o600 });
      now += GLANCE_SCREEN_ASK_TTL_MS + 1000;
      assert.equal((await post({ type: "screen-answer", askId: staleAsk.id, choice: "allow" })).status, 410);

      // Snapshot updated without activeAsk (cleared/expired) -> 410 Gone.
      const cleared = buildGlanceSnapshot({ now: now + 5000, screenAsks: [] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(cleared), { mode: 0o600 });
      assert.equal((await post({ type: "screen-answer", askId: symAsk.id, choice: "allow" })).status, 410);

      // Symlinked screen-ans directory -> 400 (not 500).
      const liveAsk = codexScreenAsk("t5", codexPrompt("npm run lint"), { repo: "app", at: now / 1000 });
      const liveSnap = buildGlanceSnapshot({ now, screenAsks: [liveAsk] });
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
