import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { URL, fileURLToPath } from "node:url";
import { setImmediate } from "node:timers";
import { fake, resetFake } from "./fake/herdr.mjs";

const { CLI_FOUND, CODEX } = await import("../accounts.js");
const { collectQuotas, quotaPollingMode, resetQuotaCaches } = await import("../quota.js");
const HELPER = fileURLToPath(new URL("../runtime/codex-quota.mjs", import.meta.url));

const SAMPLE_RPC_OK = JSON.stringify({
  id: 2,
  result: {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1799000000 },
      secondary: { usedPercent: 44, windowDurationMins: 10080, resetsAt: 1799500000 },
    },
  },
});

const SAMPLE_WHAM = {
  rate_limit: {
    primary_window: { used_percent: 31, limit_window_seconds: 18000, reset_at: 1799000000 },
    secondary_window: { used_percent: 72, limit_window_seconds: 604800, reset_at: 1799500000 },
  },
};

function isCodexAppServerCall(cmd, args) {
  return cmd === "node" && args[0] === "/home/test/.config/herdr-app/mods/relevo/runtime/codex-quota.mjs";
}

// What the login shell answers when codex is a plain executable and keeps its login in ~/.codex.
const plainCodex = (cmd, args) => (args.some((arg) => arg.includes("whence")) ? { code: 0, stdout: "welcome\nrelevo-codex-home=/home/test/.codex\n" } : null);

beforeEach(() => {
  resetFake();
  resetQuotaCaches();
  fake.stored[CLI_FOUND] = { codex: true };
});

test("quotaPollingMode defaults to passive when unset or invalid and honors direct", () => {
  assert.equal(quotaPollingMode({}), "passive");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: undefined }), "passive");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: null }), "passive");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "auto" }), "passive");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "passive" }), "passive");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "direct" }), "direct");
});

test("unset QUOTA_POLLING defaults to passive and never touches Keychain, shasum, auth.json, or fetch", async () => {
  const execCalls = [];
  const readPaths = [];
  fake.read = (p) => {
    readPaths.push(p);
    return fake.files[p] ?? null;
  };
  fake.exec = (cmd, args, opts) => {
    execCalls.push({ cmd, args, opts });
    if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected command" };
  };
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw Error("should not fetch"); };
  try {
    const out = await collectQuotas({});
    assert.deepEqual(Object.keys(out), ["codex"]);
    assert.equal(execCalls.some((c) => c.cmd === "security" || c.cmd === "shasum"), false);
    assert.equal(readPaths.some((p) => p.includes("auth.json")), false);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("passive mode reads Codex via codex app-server and never touches Keychain, auth.json, or fetch", async () => {
  const execCalls = [];
  const readPaths = [];
  fake.read = (path) => {
    readPaths.push(path);
    return fake.files[path] ?? null;
  };
  fake.exec = (cmd, args, opts) => {
    execCalls.push({ cmd, args, opts });
    if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected command" };
  };
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw Error("should not fetch"); };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.deepEqual(Object.keys(out), ["codex"]);
    assert.deepEqual(out.codex.rate_limits, {
      five_hour: { used_percentage: 18, resets_at: 1799000000, window_seconds: 18000 },
      seven_day: { used_percentage: 44, resets_at: 1799500000, window_seconds: 604800 },
    });
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].opts.timeout, 30000);
    assert.deepEqual(execCalls[0].args.slice(1, 3), ["25000", "30000"]);
    assert.match(execCalls[0].args.at(-1), /; codex app-server \);/);
    assert.equal(execCalls.some((c) => c.cmd === "security"), false);
    assert.equal(readPaths.some((p) => p.includes("auth.json")), false);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("codex app-server reads are throttled to at most once every 5 minutes (success and errors)", async () => {
  const origNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  let calls = 0;
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) {
      calls += 1;
      return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  try {
    const first = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.equal(calls, 1);
    assert.equal(first.codex.rate_limits.five_hour.used_percentage, 18);

    // Within 5 minutes: cached, no new subprocess spawned.
    now += 4 * 60_000;
    const second = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.equal(calls, 1);
    assert.equal(second.codex.rate_limits.five_hour.used_percentage, 18);

    // Past 5 minutes: re-invokes codex app-server; errors are cached too.
    now += 2 * 60_000;
    fake.exec = (cmd, args) => {
      if (isCodexAppServerCall(cmd, args)) {
        calls += 1;
        return { code: 1, stdout: "", stderr: "not logged in" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    const third = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.equal(calls, 2);
    assert.match(third.codex.error, /sign-in/);

    now += 4 * 60_000;
    const fourth = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.equal(calls, 2);
    assert.match(fourth.codex.error, /sign-in/);
  } finally {
    Date.now = origNow;
  }
});

test("direct mode tries codex app-server first and skips auth.json when supported", async () => {
  const readPaths = [];
  fake.read = (path) => {
    readPaths.push(path);
    return fake.files[path] ?? null;
  };
  fake.files["/home/test/.codex/auth.json"] = JSON.stringify({ tokens: { access_token: "tok" } });
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    return { code: 1, stdout: "", stderr: "no keychain" };
  };
  const fetched = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetched.push(url);
    return { ok: true, json: async () => SAMPLE_WHAM };
  };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "direct" });
    assert.equal(out.codex.rate_limits.five_hour.used_percentage, 18);
    assert.equal(readPaths.some((p) => p.includes("auth.json")), false);
    assert.equal(fetched.some((u) => u.includes("wham/usage")), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("direct mode falls back to auth.json only when codex app-server is unsupported; passive never falls back", async () => {
  const unsupportedResponses = [
    { name: "RPC -32601", res: { code: 0, stdout: JSON.stringify({ id: 2, error: { code: -32601, message: "Method not found" } }), stderr: "" } },
    { name: "unknown subcommand", res: { code: 2, stdout: "", stderr: "error: unrecognized subcommand 'app-server'" } },
  ];

  for (const { name, res } of unsupportedResponses) {
    resetFake();
    resetQuotaCaches();
    fake.stored[CLI_FOUND] = { codex: true };
    const readPaths = [];
    fake.read = (path) => {
      readPaths.push(path);
      return fake.files[path] ?? null;
    };
    fake.files["/home/test/.codex/auth.json"] = JSON.stringify({ tokens: { access_token: "tok", account_id: "acc-1" } });
    fake.exec = (cmd, args) => {
      if (isCodexAppServerCall(cmd, args)) return res;
      return plainCodex(cmd, args) ?? { code: 1, stdout: "", stderr: "no keychain" };
    };
    const fetched = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      fetched.push(url);
      return { ok: true, json: async () => SAMPLE_WHAM };
    };
    try {
      // Passive mode must NEVER read auth.json or call fetch even when app-server is unsupported.
      const passive = await collectQuotas({ QUOTA_POLLING: "passive" });
      assert.match(passive.codex.error, /unsupported/, name);
      assert.equal(readPaths.some((p) => p.includes("auth.json")), false, name);
      assert.equal(fetched.length, 0, name);

      // Direct mode falls back to auth.json + wham/usage when app-server is unsupported.
      const direct = await collectQuotas({ QUOTA_POLLING: "direct" });
      assert.equal(direct.codex.rate_limits.five_hour.used_percentage, 31, name);
      assert.equal(direct.codex.rate_limits.seven_day.used_percentage, 72, name);
      assert.equal(readPaths.some((p) => p.includes("auth.json")), true, name);
      assert.equal(fetched.some((u) => u.includes("wham/usage")), true, name);
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

test("direct mode does NOT fall back to auth.json on non-unsupported codex app-server failures", async () => {
  const readPaths = [];
  fake.read = (path) => {
    readPaths.push(path);
    return fake.files[path] ?? null;
  };
  fake.files["/home/test/.codex/auth.json"] = JSON.stringify({ tokens: { access_token: "tok" } });
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) {
      return { code: 0, stdout: JSON.stringify({ id: 2, error: { code: -32001, message: "Not signed in" } }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "no keychain" };
  };
  let fetched = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched += 1; return { ok: true, json: async () => SAMPLE_WHAM }; };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "direct" });
    assert.match(out.codex.error, /sign-in/);
    assert.equal(readPaths.some((p) => p.includes("auth.json")), false);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("codex app-server runs the launcher in the interactive login shell, as sessions do", async (t) => {
  const origLauncher = CODEX.launcher;
  t.after(() => { CODEX.launcher = origLauncher; });
  CODEX.launcher = "cx";
  const seen = [];
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) {
      seen.push(args);
      return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const out = await collectQuotas({ QUOTA_POLLING: "passive" });
  assert.equal(out.codex.rate_limits.five_hour.used_percentage, 18);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].at(-2), "-ilc");
  assert.match(seen[0].at(-1), /; cx app-server \);/);
});

test("passive mode starts codex app-server only once Reviews has seen the Codex CLI", async () => {
  delete fake.stored[CLI_FOUND];
  let calls = 0;
  fake.exec = () => { calls += 1; return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" }; };
  assert.deepEqual(await collectQuotas({ QUOTA_POLLING: "passive" }), {});
  assert.equal(calls, 0);
});

test("cached codex app-server result preserves its original updated timestamp and deduplicates in-flight calls", async () => {
  const origNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  let calls = 0;
  let release;
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) {
      calls += 1;
      return new Promise((resolve) => { release = () => resolve({ code: 0, stdout: SAMPLE_RPC_OK, stderr: "" }); });
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  try {
    const p1 = collectQuotas({ QUOTA_POLLING: "passive" });
    const p2 = collectQuotas({ QUOTA_POLLING: "passive" });
    while (!release) await new Promise(setImmediate);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1, "concurrent polls share one in-flight codex app-server process");
    assert.equal(r1.codex.updated, Math.floor(now / 1000));
    assert.equal(r2.codex.updated, Math.floor(now / 1000));

    now += 4 * 60_000;
    const r3 = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.equal(calls, 1);
    assert.equal(r3.codex.updated, Math.floor(1_700_000_000_000 / 1000), "cached hit keeps original capture timestamp");
  } finally {
    Date.now = origNow;
  }
});

test("passive mode skips Codex when CLI_FOUND reports codex is not installed", async () => {
  fake.stored[CLI_FOUND] = { codex: false };
  let calls = 0;
  fake.exec = () => { calls += 1; return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" }; };
  const out = await collectQuotas({ QUOTA_POLLING: "passive" });
  assert.deepEqual(out, {});
  assert.equal(calls, 0);
});

test("direct mode falls back on exit 127/124 for the default launcher only", async (t) => {
  const origLauncher = CODEX.launcher;
  t.after(() => { CODEX.launcher = origLauncher; });
  fake.files["/home/test/.codex/auth.json"] = JSON.stringify({ tokens: { access_token: "tok" } });
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) return { code: 127, stdout: "", stderr: "command not found: node" };
    return plainCodex(cmd, args) ?? { code: 1, stdout: "", stderr: "no keychain" };
  };
  let fetched = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched += 1; return { ok: true, json: async () => SAMPLE_WHAM }; };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "direct" });
    assert.equal(out.codex.rate_limits.five_hour.used_percentage, 31);
    assert.equal(fetched, 1);

    resetQuotaCaches();
    CODEX.launcher = "codex-work";
    const custom = await collectQuotas({ QUOTA_POLLING: "direct" });
    assert.equal(custom.codex.error, "codex not found; the launcher may use another account");
    assert.equal(fetched, 1, "a custom launcher never reads the default ~/.codex/auth.json");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("the helper ignores server requests with colliding id, handles id:null errors, and flushes stderr", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-rpc-"));
  const stub = path.join(dir, "stub-codex");
  fs.writeFileSync(stub, `#!/usr/bin/env node
const mode = process.env.STUB_MODE || "ok";
if (mode === "unsupported") {
  process.stderr.write("error: unrecognized subcommand 'app-server'\\n", () => process.exit(2));
} else {
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d.toString();
    for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id === 1) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }) + "\\n");
      } else if (msg.id === 2) {
        if (mode === "null-error") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }) + "\\n");
        } else {
          // Server-initiated request reusing id:2 must be ignored in favor of the real response.
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/ping", params: {} }) + "\\n");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1799000000 } } } }) + "\\n");
        }
      }
    }
  });
}
`, { mode: 0o755 });
  try {
    const ok = spawnSync(process.execPath, [HELPER, "4000", "1000", stub, "app-server"], {
      env: { ...process.env, STUB_MODE: "ok" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /"usedPercent":12/);

    const nullErr = spawnSync(process.execPath, [HELPER, "4000", "1000", stub, "app-server"], {
      env: { ...process.env, STUB_MODE: "null-error" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(nullErr.status, 0);
    assert.match(nullErr.stdout, /Invalid request/);

    const unsup = spawnSync(process.execPath, [HELPER, "4000", "1000", stub, "app-server"], {
      env: { ...process.env, STUB_MODE: "unsupported" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(unsup.status, 2);
    assert.match(unsup.stderr, /unrecognized subcommand/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("codex-quota.mjs asks once more without params only when they are refused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-retry-"));
  const stub = path.join(dir, "stub-codex"), log = path.join(dir, "sent");
  const configCheck = fileURLToPath(new URL("../runtime/codex-config-check.mjs", import.meta.url));
  fs.writeFileSync(stub, `#!/usr/bin/env node
const fs = require("fs");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) return console.log(JSON.stringify({ id: 1, result: {} }));
  if (msg.id === undefined) return;
  fs.appendFileSync(process.env.STUB_LOG, line + "\\n");
  console.log(JSON.stringify({ id: msg.id, error: JSON.parse(process.env.STUB_ERROR) }));
});
`, { mode: 0o755 });
  const sent = (error, helper = HELPER, args = []) => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(process.execPath, [helper, "4000", "100", ...args, stub, "app-server"], {
      env: { ...process.env, STUB_ERROR: JSON.stringify(error), STUB_LOG: log }, encoding: "utf8", timeout: 5000,
    });
    return { out: r.stdout, params: fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).params ?? null) };
  };
  const asked = { excludeResetCreditDetails: true };
  try {
    // Refused twice: the second answer stands.
    const refused = sent({ code: -32602, message: "Invalid params" });
    assert.deepEqual(refused.params, [asked, null]);
    assert.match(refused.out, /"id":3/);
    for (const error of [{ code: -32600, message: "Invalid request: unknown variant `account/rateLimits/read`" }, { code: -32603, message: "Internal error" }]) {
      assert.deepEqual(sent(error).params, [asked], error.message);
    }
    assert.equal(sent({ code: -32602, message: "Invalid params" }, configCheck, [dir]).params.length, 1, "config/read needs its params");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a Codex answer with no usage at all is an error, from its server or the usage endpoint", async () => {
  // Windowless all-null response still triggers direct fallback (or "no rate limits" in passive mode).
  fake.exec = (cmd, args) => {
    if (isCodexAppServerCall(cmd, args)) {
      return {
        code: 0,
        stdout: JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: null, rateLimits: { primary: null, secondary: null, spendControlReached: null } } }),
        stderr: "",
      };
    }
    return plainCodex(cmd, args) ?? { code: 1, stdout: "", stderr: "" };
  };
  const passive = await collectQuotas({ QUOTA_POLLING: "passive" });
  assert.equal(passive.codex.error, "no rate limits");

  // Direct wham/usage fallback returning an empty/unparseable payload fails with "no rate limits" instead of empty {}.
  resetQuotaCaches();
  fake.files["/home/test/.codex/auth.json"] = JSON.stringify({ tokens: { access_token: "tok" } });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ rate_limit: { primary_window: null, secondary_window: null } }) });
  try {
    const direct = await collectQuotas({ QUOTA_POLLING: "direct" });
    assert.equal(direct.codex.error, "no rate limits");
    assert.equal(direct.codex.rate_limits, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("a ps that fails while the helper ends still gives the server its SIGTERM and time, then takes it down", async (t) => {
  const dirs = [], pids = [];
  const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
  t.after(() => {
    for (const pid of pids.filter(alive)) process.kill(pid, "SIGKILL");
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });
  // `ps` failing every time, only when the server's processes are first listed, or only while they are waited for.
  const runs = ["true", '[ "$n" -eq 1 ]', '[ "$n" -eq 2 ]'].map((fails) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-ps-"));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, "ps"), `#!/bin/sh\necho >> "${dir}/calls"; n=$(($(wc -l < "${dir}/calls")))\nif ${fails}; then exit 1; fi\nexec /bin/ps "$@"\n`, { mode: 0o755 });
    // A server that needs a moment after SIGTERM to finish, and then still won't stop by itself.
    fs.writeFileSync(path.join(dir, "stub-codex"), `#!/usr/bin/env node
const fs = require("node:fs"), note = (name) => fs.writeFileSync(${JSON.stringify(dir)} + "/" + name, String(process.pid));
note("pid");
process.on("SIGTERM", () => setTimeout(() => note("finished"), 700));
process.stdin.on("data", () => process.stdout.write('{"id":1,"result":{}}\\n{"id":2,"result":{}}\\n'));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [HELPER, "4000", "100", path.join(dir, "stub-codex")], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(r.status, 0);
    pids.push(Number(fs.readFileSync(path.join(dir, "pid"), "utf8")));
    return { dir, fails, pid: pids.at(-1) };
  });
  for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
  for (const { dir, fails, pid } of runs) {
    assert.equal(fs.existsSync(path.join(dir, "finished")), true, `ps fails when ${fails}: time to finish`);
    assert.equal(alive(pid), false, `ps fails when ${fails}: stopped`);
  }
});

const SAMPLE_CLAUDE_USAGE = {
  five_hour: { utilization: 22, resets_at: "2027-01-02T10:00:00Z" },
  seven_day: { utilization: 51, resets_at: "2027-01-08T10:00:00Z" },
};

test("direct mode on macOS hashes claudeDir in-process without shasum and reads Keychain", async () => {
  const hashOf = (p) => createHash("sha256").update(p).digest("hex").slice(0, 8);
  const personalSvc = `Claude Code-credentials-${hashOf("/home/test/.claude")}`;
  const workSvc = `Claude Code-credentials-${hashOf("/home/test/.claude-work")}`;
  const future = Date.now() + 3_600_000;

  for (const win of [{ platform: "macos" }, null]) {
    resetFake();
    resetQuotaCaches();
    fake.window = win;
    fake.stored[CLI_FOUND] = { codex: true };
    const execCalls = [];
    fake.exec = (cmd, args) => {
      execCalls.push({ cmd, args });
      if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
      if (cmd === "security" && args[2] === personalSvc) {
        return { code: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: "mac-personal-tok", expiresAt: future } }), stderr: "" };
      }
      if (cmd === "security" && args[2] === workSvc) {
        return { code: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: "mac-work-tok", expiresAt: future } }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "not found" };
    };
    const seenAuth = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      seenAuth.push([url, init?.headers?.Authorization]);
      return { ok: true, json: async () => SAMPLE_CLAUDE_USAGE };
    };
    try {
      const out = await collectQuotas({ QUOTA_POLLING: "direct" });
      assert.equal(out.personal.rate_limits.five_hour.used_percentage, 22);
      assert.equal(out.work.rate_limits.seven_day.used_percentage, 51);
      assert.equal(execCalls.some((c) => c.cmd === "sh" || c.cmd === "shasum"), false);
      assert.deepEqual(
        execCalls.filter((c) => c.cmd === "security").map((c) => c.args),
        [
          ["find-generic-password", "-s", personalSvc, "-w"],
          ["find-generic-password", "-s", workSvc, "-w"],
        ],
      );
      assert.deepEqual(seenAuth, [
        ["https://api.anthropic.com/api/oauth/usage", "Bearer mac-personal-tok"],
        ["https://api.anthropic.com/api/oauth/usage", "Bearer mac-work-tok"],
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

test("direct mode on Linux reads <claudeDir>/.credentials.json without calling security, shasum, or secret-tool", async () => {
  fake.window = { platform: "linux" };
  const future = Date.now() + 3_600_000;
  fake.files["/home/test/.claude/.credentials.json"] = JSON.stringify({
    claudeAiOauth: { accessToken: "linux-personal-tok", expiresAt: future },
  });
  fake.files["/home/test/.claude-work/.credentials.json"] = JSON.stringify({
    claudeAiOauth: { accessToken: "linux-work-tok", expiresAt: future },
  });
  const execCalls = [];
  fake.exec = (cmd, args) => {
    execCalls.push({ cmd, args });
    if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const seenAuth = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seenAuth.push([url, init?.headers?.Authorization]);
    return { ok: true, json: async () => SAMPLE_CLAUDE_USAGE };
  };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "direct" });
    assert.equal(out.personal.rate_limits.five_hour.used_percentage, 22);
    assert.equal(out.personal.rate_limits.seven_day.used_percentage, 51);
    assert.equal(out.work.rate_limits.five_hour.used_percentage, 22);
    assert.equal(execCalls.some((c) => ["security", "shasum", "secret-tool", "sh"].includes(c.cmd)), false);
    assert.deepEqual(seenAuth, [
      ["https://api.anthropic.com/api/oauth/usage", "Bearer linux-personal-tok"],
      ["https://api.anthropic.com/api/oauth/usage", "Bearer linux-work-tok"],
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("direct mode on Linux handles missing, whitespace, corrupt, expired, and tokenless .credentials.json safely", async () => {
  const cases = [
    { name: "missing file", content: undefined, expected: "no Claude credentials" },
    { name: "whitespace file", content: "   \n\t ", expected: "no Claude credentials" },
    { name: "corrupt JSON", content: "{bad-json-do-not-leak-payload", expected: "unreadable login" },
    { name: "expired token", content: JSON.stringify({ claudeAiOauth: { accessToken: "old-tok", expiresAt: Date.now() - 60_000 } }), expected: "token expired" },
    { name: "missing accessToken", content: JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 60_000 } }), expected: "missing access token" },
  ];

  for (const { name, content, expected } of cases) {
    resetFake();
    resetQuotaCaches();
    fake.window = { platform: "linux" };
    fake.stored[CLI_FOUND] = { codex: true };
    if (content !== undefined) fake.files["/home/test/.claude/.credentials.json"] = content;
    const execCalls = [];
    fake.exec = (cmd, args) => {
      execCalls.push({ cmd, args });
      if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { fetchCalls += 1; throw Error("should not fetch"); };
    try {
      const out = await collectQuotas({ QUOTA_POLLING: "direct" });
      assert.equal(out.personal.error, expected, name);
      assert.equal(out.personal.error.includes("do-not-leak"), false, name);
      assert.equal(out.personal.error.includes(".credentials.json"), false, name);
      assert.equal(out.work.error, "no Claude credentials", name);
      assert.equal(execCalls.some((c) => ["security", "shasum", "secret-tool", "sh"].includes(c.cmd)), false, name);
      assert.equal(fetchCalls, 0, name);
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

test("passive mode on Linux never reads .credentials.json or calls security, shasum, or secret-tool", async () => {
  fake.window = { platform: "linux" };
  fake.files["/home/test/.claude/.credentials.json"] = JSON.stringify({
    claudeAiOauth: { accessToken: "linux-personal-tok", expiresAt: Date.now() + 3_600_000 },
  });
  const readPaths = [];
  fake.read = (p) => {
    readPaths.push(p);
    return fake.files[p] ?? null;
  };
  const execCalls = [];
  fake.exec = (cmd, args) => {
    execCalls.push({ cmd, args });
    if (isCodexAppServerCall(cmd, args)) return { code: 0, stdout: SAMPLE_RPC_OK, stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw Error("should not fetch"); };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.deepEqual(Object.keys(out), ["codex"]);
    assert.equal(readPaths.some((p) => p.includes(".credentials.json")), false);
    assert.equal(execCalls.some((c) => ["security", "shasum", "secret-tool", "sh"].includes(c.cmd)), false);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
