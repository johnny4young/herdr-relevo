// Unit tests for the read-only local Relevo MCP server (scripts/relevo-mcp.mjs).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { TOOLS, handleMessage, runMcpServer, sanitize } from "../relevo-mcp.mjs";

let root = null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relevo-mcp-"));
});

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

function seedHome() {
  const home = join(root, "home");
  const appHome = join(root, "app");
  mkdirSync(join(home, ".cache", "herdr-relevo"), { recursive: true });
  mkdirSync(join(home, ".local", "state", "relevo", "usage"), { recursive: true });
  mkdirSync(join(appHome, "relevo-workflow"), { recursive: true });
  mkdirSync(join(appHome, "relevo-install"), { recursive: true });
  writeFileSync(join(appHome, "relevo-install", "installed.json"), JSON.stringify({ version: "0.29.0", files: {} }));
  writeFileSync(join(home, ".cache", "herdr-relevo", "quota-personal.json"), JSON.stringify({
    updated: 1700000000,
    access_token: "sk-ant-secret12345",
    rate_limits: { five_hour: { used_percentage: 42, resets_at: 1700010000 }, seven_day: { used_percentage: 18 } },
  }));
  writeFileSync(join(appHome, "relevo-workflow", "state.json"), JSON.stringify({
    goals: [{ id: "g1", title: "Ship Wave 4" }],
    tasks: [{ id: "t1", title: "Review auth", state: "running", pr: "https://github.com/acme/api/pull/9", executor: { address: "a1" } }],
  }));
  writeFileSync(join(appHome, "relevo-workflow", "trains.json"), JSON.stringify({
    "tr-1": { id: "tr-1", repo: "acme/api", status: "running", cars: [{ number: 9, status: "merging" }] },
  }));
  writeFileSync(join(home, ".local", "state", "relevo", "usage", "report.json"), JSON.stringify({
    updated: 1700000100,
    sessions: [{ id: "s1", account: "personal", surface: "terminal", project: "api", title: "Uses ghp_secret999 token", last: "2026-12-24T00:00:00Z" }],
  }));
  return { home, appHome };
}

test("sanitize strips secret keys and redacts credential-shaped strings recursively", () => {
  const clean = sanitize({
    ok: true,
    api_key: "drop-me",
    authorization: "Bearer abc.def",
    nested: { note: "Found sk-ant-xyz123 and op://Vault/Item/pw and ghp_abc123", password: "nope" },
  });
  assert.equal("api_key" in clean, false);
  assert.equal("authorization" in clean, false);
  assert.equal("password" in clean.nested, false);
  assert.doesNotMatch(clean.nested.note, /sk-ant-|op:\/\/|ghp_/);
  assert.match(clean.nested.note, /\[REDACTED\]/);
});

test("handleMessage serves initialize, tools/list, and all 4 read-only tools without leaking secrets", () => {
  const ctx = seedHome();
  const init = handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }, ctx);
  assert.equal(init.result.serverInfo.name, "herdr-relevo");

  const list = handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx);
  assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));

  const status = JSON.parse(handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "relevo_status" } }, ctx).result.content[0].text);
  assert.equal(status.version, "0.29.0");
  assert.equal(status.tasks.running, 1);
  assert.equal(status.trains.running, 1);

  const quotasRaw = handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "relevo_quotas" } }, ctx).result.content[0].text;
  assert.doesNotMatch(quotasRaw, /sk-ant-secret/);
  assert.equal(JSON.parse(quotasRaw).personal.five_hour.used_percentage, 42);

  const prs = JSON.parse(handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "relevo_prs" } }, ctx).result.content[0].text);
  assert.equal(prs.trains.length, 1);
  assert.equal(prs.taskPrs[0].pr, "https://github.com/acme/api/pull/9");

  const agentsRaw = handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "relevo_agents" } }, ctx).result.content[0].text;
  assert.doesNotMatch(agentsRaw, /ghp_secret999/);
  assert.equal(JSON.parse(agentsRaw).runAgents[0].executor, "a1");

  const missing = handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "relevo_write" } }, ctx);
  assert.equal(missing.result.isError, true);
});

test("runMcpServer handles newline-delimited JSON-RPC over stdio and ignores notifications", async () => {
  const { home, appHome } = seedHome();
  const input = new PassThrough(), output = new PassThrough();
  const chunks = [];
  output.on("data", (d) => chunks.push(d.toString()));
  const done = runMcpServer({ env: { HOME: home, HERDR_APP_HOME: appHome }, input, output });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" })}\n`);
  input.write("not-json\n");
  input.end();
  await done;
  const lines = chunks.join("").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 9);
  assert.equal(lines[1].error.code, -32700);
});
