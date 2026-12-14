import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";

const { CODEX } = await import("../accounts.js");
const { collectQuotas, quotaPollingMode, resetQuotaCaches } = await import("../quota.js");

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
  return cmd === "/usr/bin/env" && args.includes('node -e "$1" -- "$2" "$3"');
}

beforeEach(() => {
  resetFake();
  resetQuotaCaches();
});

test("quotaPollingMode defaults to direct when unset and honors passive", () => {
  assert.equal(quotaPollingMode({}), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: undefined }), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: null }), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "direct" }), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "passive" }), "passive");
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
    // Mode and launcher travel as positional args, never interpolated into the shell script.
    assert.deepEqual(execCalls[0].args.slice(-2), ["bin", "codex"]);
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
    assert.match(third.codex.error, /not logged in/);

    now += 60_000;
    const fourth = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.equal(calls, 2);
    assert.match(fourth.codex.error, /not logged in/);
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
    const readPaths = [];
    fake.read = (path) => {
      readPaths.push(path);
      return fake.files[path] ?? null;
    };
    fake.files["/home/test/.codex/auth.json"] = JSON.stringify({ tokens: { access_token: "tok", account_id: "acc-1" } });
    fake.exec = (cmd, args) => {
      if (isCodexAppServerCall(cmd, args)) return res;
      return { code: 1, stdout: "", stderr: "no keychain" };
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
    assert.match(out.codex.error, /Not signed in/);
    assert.equal(readPaths.some((p) => p.includes("auth.json")), false);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("codexAppServer honors custom CODEX.launcher via positional args without shell interpolation", async (t) => {
  const origLauncher = CODEX.launcher;
  t.after(() => { CODEX.launcher = origLauncher; });
  CODEX.launcher = "CODEX_HOME=$HOME/.codex-work codex";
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
  // The shell script itself stays static; launcher travels only in positional args.
  assert.equal(seen[0].includes('node -e "$1" -- "$2" "$3"'), true);
  assert.deepEqual(seen[0].slice(-2), ["sh", "CODEX_HOME=$HOME/.codex-work codex"]);
});
