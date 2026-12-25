// The MCP server answers from Relevo's real files, with the fields it names and nothing else of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { TOOLS, handleMessage, runMcpServer } from "../relevo-mcp.mjs";

function homes(t) {
  const root = mkdtempSync(join(tmpdir(), "relevo-mcp-")), home = join(root, "home"), appHome = join(root, "app");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
  put(join(home, ".cache/herdr-relevo/quota-personal.json"), { updated: 1700000000, access_token: "sk-ant-secret-0123456789", rate_limits: { five_hour: { used_percentage: 42, resets_at: 1700010000 } } });
  put(join(home, ".cache/herdr-relevo/quota-work.json"), { updated: 1700000001, rate_limits: null });
  put(join(appHome, "relevo-goals.json"), { goals: [{ id: "g1", title: "Rate limits", outcome: "PRIVATE outcome" }] });
  put(join(appHome, "relevo-workflow/state.json"), { tasks: [{ id: "t1", goalId: "g1", title: "Use ghp_abcdefghij0123456789", criteria: "PRIVATE prompt", root: "/w/PRIVATE", state: "running", round: 2,
    executor: { address: "t4", label: "Work" }, worktree: { path: "/w/PRIVATE", branch: "run/limits", prUrl: "https://github.com/acme/api/pull/9" }, attempts: [{ prompt: "PRIVATE prompt" }], checksResult: [{ stdout: "PRIVATE" }] }] });
  put(join(appHome, "relevo-workflow/trains.json"), { a: { id: "a", repo: "acme/api", base: "main", status: "paused", updatedAt: 1, cars: [{ number: 9, title: "Limits", url: "u", status: "paused", note: "It did not merge", detail: "PRIVATE /w/x ghp_abcdefghij0123456789", head: "x" }] } });
  return { home, appHome };
}
const call = (name, ctx) => handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }, ctx);

test("quotas, runs and Land Trains come from the files Relevo writes, without prompts, paths, output or tokens", (t) => {
  const ctx = homes(t), read = (name) => JSON.parse(call(name, ctx).result.content[0].text);
  assert.deepEqual(read("relevo_quotas").personal, { updated: 1700000000, five_hour: { used_percentage: 42, resets_at: 1700010000 }, seven_day: null });
  assert.deepEqual(read("relevo_runs"), [{ run: "Rate limits", task: "Use [redacted]", state: "running", paused: false, attempt: 2, writer: "Work", reviewer: null, branch: "run/limits", pull_request: "https://github.com/acme/api/pull/9" }]);
  assert.deepEqual(read("relevo_land_trains")[0].pull_requests, [{ number: 9, title: "Limits", url: "u", status: "paused", note: "It did not merge" }]);
  assert.deepEqual(read("relevo_quotas").work, { updated: 1700000001, five_hour: null, seven_day: null });
  for (const { name } of TOOLS) assert.doesNotMatch(call(name, ctx).result.content[0].text, /PRIVATE|sk-ant|ghp_/, name);
  assert.equal(call("relevo_write", ctx).error.code, -32602);
});

test("a machine without Relevo's files gets empty answers", (t) => {
  const ctx = { home: homes(t).home, appHome: "/nowhere" };
  assert.deepEqual(TOOLS.slice(1).map(({ name }) => call(name, ctx).result.content[0].text), ["[]", "[]"]);
});

test("a file it can't make sense of is an error of that tool, on the protocol", (t) => {
  const { home, appHome } = homes(t);
  writeFileSync(join(appHome, "relevo-workflow/trains.json"), JSON.stringify({ a: { id: "a" } }));
  assert.deepEqual(call("relevo_land_trains", { home, appHome }).error, { code: -32603, message: "Relevo could not read what relevo_land_trains answers with" });
});

test("over stdio it says who it is, lists its tools as read-only and skips notifications", async (t) => {
  const { home, appHome } = homes(t), input = new PassThrough(), output = new PassThrough(), said = [];
  output.on("data", (d) => said.push(d.toString()));
  const done = runMcpServer({ env: { HOME: home, HERDR_APP_HOME: appHome }, input, output });
  for (const line of [{ id: 1, method: "initialize" }, { method: "notifications/initialized" }, { id: 2, method: "tools/list" }]) input.write(`${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`);
  input.end("not json\n");
  assert.equal(await done, 0);
  const [hello, list, bad, ...more] = said.join("").trim().split("\n").map((line) => JSON.parse(line));
  assert.match(hello.result.serverInfo.version, /^\d+\.\d+\.\d+$/);
  assert.ok(list.result.tools.length === TOOLS.length && list.result.tools.every((x) => x.annotations.readOnlyHint && x.inputSchema));
  assert.equal(bad.error.code, -32700);
  assert.deepEqual(more, []);
});
